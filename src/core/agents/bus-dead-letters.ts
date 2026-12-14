/**
 * `agents bus dead-letters`: the fleet-level read of the transport dead-letter
 * sink (docs/AGENT-BUS.md "Dead letters"). Every live envelope the router
 * filed under the reserved `bus.dead-letter` address — mail that provably
 * never landed — with its parsed delivery-failure report, in the same claim
 * order `work mine`'s deadLetters section lists them (priority band, then
 * cursor). `work mine` keeps only letters whose ORIGINAL recipient is the
 * agent; this read is the operator surface the unified inbox's
 * `bus-dead-letter` items and `agents bus status`'s deadLetters probe point
 * at — the same bounded `scanBusInbox` live-receipt scan every sibling bus
 * view uses, never a second store. Read-only: no claims, no mutations.
 */
import { scanBusInbox } from '../fleet/bus-inbox.js';
import { groupAddressTopicOf } from '../fleet/bus-group.js';
import { agentChannelNameSchema, agentRefAddressMatcher, readAgentRegistry, resolveAgent, type AgentRegistry } from './bus-identity.js';
import { busBodyInReplyToMatch, busBodyJobMatch, busReadContains } from './bus-unified.js';
import { busDeadLetterRetainedBody, BUS_DEAD_LETTER_ADDRESS, BUS_DEAD_LETTER_REASONS, busDeadLetterContainsText, busDeadLetterReason,
  busDeadLetterReport, busDeadLetterSummary, type BusDeadLetterReason, type BusDeadLetterReport } from './bus-dead-letter.js';
import { busBodyClaimKeyMatch, busBodyRepoMatch, busBodyResultOutcome, busBodyThread, parseClaimKey, repoSlugSchema,
  WORK_RESULT_OUTCOMES, type WorkResultOutcome } from './bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';

/** Letters one page returns at most — the same bound `agents bus inbox --limit` keeps. */
export const BUS_DEAD_LETTERS_LIMIT_MAX = 100;

export interface BusDeadLettersOptions {
  /** Fleet root shared by the bus store and the identity registry. */
  root?: string;
  /** Read clock; default Date.now. Frozen once per read like every bus read. */
  now?: () => number;
  /** Keep only letters received at or after this epoch-ms cutoff. */
  since?: number;
  /** Keep only letters received before this epoch-ms cutoff (exclusive). */
  before?: number;
  /** Case-insensitive substring over the report's descriptive facts — the
   * same needle `busReadContains` normalizes every bus `--contains` with. */
  contains?: string;
  /** Keep only letters of this exact P0..P3 band — the letter's own priority. */
  priority?: BusPriority;
  /** Keep only the letter whose own wire id OR whose original envelope id
   * equals the value — the same dual match `work mine --id` applies. */
  id?: string;
  /** Keep only letters whose classified failure reason equals the value —
   * the closed set `agents bus status` tallies. */
  reason?: BusDeadLetterReason;
  /** Keep only letters whose ORIGINAL sender label the ref resolves to —
   * the same `agentRefAddressMatcher` rule every bus `--from` applies. */
  from?: string;
  /** Drop letters whose ORIGINAL sender label the ref resolves to. */
  excludeFrom?: string;
  /** Keep only letters whose ORIGINAL recipient label the ref resolves to. */
  to?: string;
  /** Keep only the two-way exchange the `--to` agent and this peer name —
   * the same pairwise rule `work mine --with`'s deadLetters section and the
   * reply-thread read's `--with` apply, decided on the report's ORIGINAL
   * `to`/`from`: one endpoint a label of the `--to` identity, the other a
   * label of the peer, in either direction. It requires `to` and replaces
   * the `--to` recipient predicate rather than narrowing it, so both legs
   * of the exchange list; a report naming no provable original endpoint
   * pair never lists — unknown stays out, never a widened match. */
  with?: string;
  /** Keep only letters whose ORIGINAL recipient carries `group:<name>:` —
   * the same raw room prefix every bus read's `--channel` matches. */
  channel?: string;
  /** Keep only letters whose ORIGINAL recipient is a well-formed
   * `group:<room>:<topic>` address carrying this exact topic component —
   * the same `groupAddressTopicOf` match every bus read's `--topic`
   * applies, composing with `channel` into one room AND one topic while a
   * report naming an agent address, a bare label or a `group:<room>`
   * without a topic never matches. The value takes the strict
   * channel-name grammar; a report proving no group-address recipient
   * never matches either. */
  topic?: string;
  /** Keep only letters whose ORIGINAL envelope kind equals the value. */
  bodyKind?: string;
  /** Keep only letters whose retained ORIGINAL envelope body names this
   * job id under the shared `busBodyJobMatch` rule every bus read's
   * `--job` applies — a `work.post`/`work.status`/`work.result` or wake
   * `jobId`, a `worker-handoff` `taskId`, or a `job:<id>` v2 thread
   * label on a `note`/`context` body. The verdict reads the original
   * body the letter retained (`payload.envelope.body`, kept only when
   * the payload fit the wire bound): a `payloadDropped` letter, a
   * report that kept no envelope, or a body naming no job never
   * matches — unknown stays out, never a widened match. The value
   * takes the same printable-label bound every bus `--job` validates;
   * anything else is an invalid read. */
  job?: string;
  /** Keep only letters whose retained ORIGINAL envelope body declares a
   * claim key overlapping this v2 claim key under `claimKeysOverlap` — the
   * same `busBodyClaimKeyMatch` verdict `claim list --key`, `work feed
   * --key` and every other bus read's `--key` apply: a `work.post` body's
   * `claimKeys` entries or a `work.claim`/`work.release`/`work.result`
   * body's own `claimKey`. The verdict reads the original body the letter
   * retained (`payload.envelope.body`, kept only when the payload fit the
   * wire bound): a `payloadDropped` letter, a report that kept no
   * envelope, or a body declaring no key never matches — unknown stays
   * out, never a widened match. The value takes the `parseClaimKey`
   * grammar; anything else is an invalid read. */
  key?: string;
  /** Keep only letters whose retained ORIGINAL envelope body carries this
   * v2 thread label under the same kind-scoped `busBodyThread` own-field
   * match every bus read's `--thread` applies — a `note`/`context` body's
   * `thread` field; every other body kind and a note declaring none never
   * matches. The verdict reads the original body the letter retained
   * (`payload.envelope.body`, kept only when the payload fit the wire
   * bound): a `payloadDropped` letter, a report that kept no envelope or
   * a body declaring no thread never matches — unknown stays out, never
   * a widened match. The value takes the same printable-label bound
   * every bus `--thread` validates; anything else is an invalid read. */
  thread?: string;
  /** Keep only letters whose retained ORIGINAL envelope body cites this
   * envelope id through its own `inReplyTo` field — the same
   * own-property exact match `busBodyInReplyToMatch` gives every bus
   * read's `--in-reply-to`, never the `replyTo` alias or a substring.
   * The verdict reads the original body the letter retained
   * (`payload.envelope.body`, kept only when the payload fit the wire
   * bound): a `payloadDropped` letter, a report that kept no envelope or
   * a body citing no `inReplyTo` never matches — unknown stays out,
   * never a widened match. The value takes the same printable-label
   * bound every bus `--in-reply-to` validates; anything else is an
   * invalid read. */
  inReplyTo?: string;
  /** Keep only letters whose retained ORIGINAL envelope body is a
   * `work.result` reporting this outcome — the same kind-scoped
   * `busBodyResultOutcome` own-field match every bus read's `--result`
   * applies, so every other body kind and a `work.result` carrying no
   * outcome never matches. The verdict reads the original body the
   * letter retained (`payload.envelope.body`, kept only when the payload
   * fit the wire bound): a `payloadDropped` letter, a report that kept
   * no envelope or a non-result body never matches — unknown stays out,
   * never a widened match. The value takes the `WORK_RESULT_OUTCOMES`
   * vocabulary; anything else is an invalid read. */
  result?: WorkResultOutcome;
  /** Keep only letters whose retained ORIGINAL envelope body provably
   * scopes to this `owner/name` repo — the same `busBodyRepoMatch` verdict
   * and `repoSlugSchema` normalization every bus read's `--repo` applies:
   * a `work.post` body's own `repo` slug equal case-insensitively, or any
   * claim key the body declares repo-scoped to it (`repo:`/`path:`/`pr:` —
   * `queue:` keys name no repo and never match). The verdict reads the
   * original body the letter retained (`payload.envelope.body`, kept only
   * when the payload fit the wire bound): a `payloadDropped` letter, a
   * report that kept no envelope or a body naming no repo never matches —
   * unknown stays out, never a widened match. The value takes the
   * owner/name slug grammar; anything else is an invalid read. */
  repo?: string;
  /** Cap the returned `letters`; `matched` still reports the filtered total
   * and `omitted` the filtered rows beyond the shown page. */
  limit?: number;
}

export interface BusDeadLetterItem {
  /** Store cursor of the retained letter. */
  cursor: number;
  /** The letter's own wire id — what `agents bus show` resolves. */
  id: string;
  /** The letter envelope's P0..P3 band. */
  priority: BusPriority;
  /** ISO receipt time of the letter. */
  ts: string;
  /** ISO deadline the retained letter stops listing at. */
  expiresAt: string;
  /** Original envelope id the report kept, or null when unprovable. */
  originalId: string | null;
  /** Original recipient routing label, or null when the report cannot prove one. */
  to: string | null;
  /** Original sender routing label, or null when the report cannot prove one. */
  from: string | null;
  /** Handle of the identity `from` resolves to, or null. */
  fromAgent: string | null;
  /** Original envelope kind the report kept, or null. */
  kind: string | null;
  /** The recorded failure reason verbatim, or null. */
  reason: string | null;
  /** The classified failure reason `--reason` filters and status tallies. */
  reasonKind: BusDeadLetterReason;
  /** Delivery attempts the report counted, or null. */
  attempts: number | null;
  /** Whether the router dropped the original payload to fit the letter. */
  payloadDropped: boolean;
  /** The scrubbed one-line report text. */
  summary: string;
}

export type BusDeadLettersResult =
  | { status: 'ok'; source: 'missing' | 'available'; letters: BusDeadLetterItem[];
      matched: number; omitted: number; truncated: boolean;
      /** Damaged retained rows the tolerant scan skipped while reading —
       * 0 on a clean scan or a verified-absent store, the verified count
       * otherwise, so a partial letter list never passes as complete. */
      skipped: number; asOf: string }
  | { status: 'invalid' | 'unavailable' | 'retryable'; reason: string };

interface DeadLetterCandidate {
  cursor: number;
  receivedAt: number;
  priority: BusPriority;
  id: string;
  expiresAt: number;
  report: BusDeadLetterReport | null;
  /** The ORIGINAL envelope body the letter retained — `payload.
   * envelope.body` — or null when the payload was dropped or the
   * retained shape cannot be proven; the only claim-key evidence a
   * dead-letter item can carry. */
  originalBody: unknown;
  summary: string;
  containsText: string;
}

const invalid = (reason: string): BusDeadLettersResult => ({ status: 'invalid', reason });

/**
 * List the live dead-letter letters, filtered and capped. A verified-missing
 * store reports `source:'missing'` with real zeros; an unreadable one reports
 * `unavailable` — never an empty page pretending health. The store is read
 * through the same tolerant `scanBusInbox` every sibling bus view uses: a
 * damaged retained row is skipped and counted in `skipped` rather than
 * failing the whole fleet-wide letter list the way the strict paged read
 * did — one bad row must not hide every letter that provably never landed.
 * A damaged file header, unsafe path or invalid clock still answers
 * `unavailable`, and `matched` is always the true filtered total over the
 * rows the scan verified, never a partial count — `omitted` the filtered
 * rows beyond the `--limit` page, the same honest-truncation pair every
 * other bounded bus list reports (`matched` before the slice, `omitted`
 * the rest) with `skipped` qualifying the coverage behind both.
 */
export function readBusDeadLetters(options: BusDeadLettersOptions = {}): BusDeadLettersResult {
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return invalid('Clock is unavailable.');
  const asOf = new Date(nowMs).toISOString();
  const contains = busReadContains(options.contains);
  if (contains === null) return invalid('--contains must be non-empty text of at most 512 characters.');
  if (options.since !== undefined && (!Number.isSafeInteger(options.since) || options.since < 0)) {
    return invalid('--since must resolve to a non-negative epoch-ms cutoff.');
  }
  if (options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 0)) {
    return invalid('--before must resolve to a non-negative epoch-ms cutoff.');
  }
  if (options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > BUS_DEAD_LETTERS_LIMIT_MAX)) {
    return invalid(`--limit must be an integer between 1 and ${BUS_DEAD_LETTERS_LIMIT_MAX}.`);
  }
  if (options.priority !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(options.priority)) {
    return invalid('--priority must be P0, P1, P2 or P3.');
  }
  if (options.reason !== undefined && !(BUS_DEAD_LETTER_REASONS as readonly string[]).includes(options.reason)) {
    return invalid(`--reason must be one of ${BUS_DEAD_LETTER_REASONS.join(', ')}.`);
  }
  // The same strict channel-name grammar every bus read's `--topic`
  // validates; matching itself is the shared `groupAddressTopicOf` parse,
  // so an unknown topic is an honest empty match, never an error and
  // never a widened one.
  if (options.topic !== undefined && !agentChannelNameSchema.safeParse(options.topic).success) {
    return invalid('--topic takes a bus channel topic (a-z, 0-9, _ -; 1-32 chars).');
  }
  // `with` takes the same printable-label bound every bus `--with` read
  // validates and binds the `--to` ref into the pairwise exchange — with
  // no addressed agent there is no exchange for the peer to pair with,
  // the same refusal the reply-thread read and `fleet bus-follow --with`
  // apply.
  if (options.with !== undefined && (typeof options.with !== 'string' ||
      !/^[\x21-\x7e]{1,128}$/.test(options.with) || options.to === undefined)) {
    return invalid('--with takes a printable routing label and requires --to.');
  }
  // `key` takes the same v2 claim-key grammar `claim list --key` and every
  // bus read's `--key` validates — repo/path/queue/pr only, so a malformed
  // value is an invalid read rather than an empty page.
  if (options.key !== undefined && (typeof options.key !== 'string' ||
      parseClaimKey(options.key) === undefined)) {
    return invalid('--key must be a v2 claim key (repo:, path:, queue: or pr:).');
  }
  // `job` takes the same printable-label bound every bus `--job` read
  // validates (`bus-page-filters`' BUS_LABEL, the wakes THREAD bound) —
  // a malformed id is an invalid read rather than an empty page.
  if (options.job !== undefined && (typeof options.job !== 'string' ||
      !/^[\x21-\x7e]{1,128}$/.test(options.job))) {
    return invalid('--job takes a printable job id (1-128 chars).');
  }
  // `thread` and `inReplyTo` take the same printable-label bound every
  // bus `--thread`/`--in-reply-to` read validates — a malformed value is
  // an invalid read rather than an empty page. `result` takes the
  // WORK_RESULT_OUTCOMES vocabulary the work feed's `--result`
  // validates — the same split the CLI's usage error and the core read's
  // invalid result keep.
  if (options.thread !== undefined && (typeof options.thread !== 'string' ||
      !/^[\x21-\x7e]{1,128}$/.test(options.thread))) {
    return invalid('--thread takes a printable thread label (1-128 chars).');
  }
  if (options.inReplyTo !== undefined && (typeof options.inReplyTo !== 'string' ||
      !/^[\x21-\x7e]{1,128}$/.test(options.inReplyTo))) {
    return invalid('--in-reply-to takes a printable envelope id (1-128 chars).');
  }
  if (options.result !== undefined &&
      !(WORK_RESULT_OUTCOMES as readonly string[]).includes(options.result)) {
    return invalid(`--result must be one of ${WORK_RESULT_OUTCOMES.join(', ')}.`);
  }
  // `repo` takes the same owner/name slug grammar the work feed's `--repo`
  // and every other bus read's `--repo` validates through `repoSlugSchema`,
  // normalized to the lowercase key `busBodyRepoMatch` compares — a
  // malformed value is an invalid read rather than an empty page.
  const repoKey = options.repo === undefined ? undefined :
    repoSlugSchema.safeParse(options.repo).success ? options.repo.toLowerCase() : null;
  if (repoKey === null) {
    return invalid('--repo must be an owner/name repo slug.');
  }

  // One tolerant snapshot scan replaces the strict page walk: it keeps every
  // live retained receipt in cursor order, skips and counts damaged rows,
  // and applies the same TTL liveness rule the paged read enforced — so the
  // candidate set is identical minus the rows no valid letter could parse
  // from anyway.
  const scan = scanBusInbox({ root: options.root, now: () => nowMs });
  if (scan.source === 'unavailable') {
    return { status: 'unavailable', reason: 'Bus store is not readable.' };
  }
  if (scan.source === 'missing') {
    return { status: 'ok', source: 'missing', letters: [], matched: 0, omitted: 0, truncated: false, skipped: 0, asOf };
  }

  // Sender/recipient refs resolve through the registry exactly like every
  // bus `--from`/`--to` read; an unreadable registry keeps literal-label
  // matching, never a widened one.
  const read = readAgentRegistry({ root: options.root });
  const registry: AgentRegistry | undefined = read.status === 'ok' ? read.registry : undefined;
  const fromMatch = options.from === undefined ? undefined : agentRefAddressMatcher(options.from, registry);
  const excludeFromMatch = options.excludeFrom === undefined ? undefined : agentRefAddressMatcher(options.excludeFrom, registry);
  const toMatch = options.to === undefined ? undefined : agentRefAddressMatcher(options.to, registry);
  // `with` keeps only the two-way exchange the `--to` agent and one peer
  // name — the same pairwise rule `work mine --with`'s deadLetters section
  // applies to these same ORIGINAL labels: one endpoint a label of the
  // `--to` identity (`toMatch`), the other a label of the peer
  // (`withPeer`), in either direction. Like the reply-thread read it
  // replaces the `--to` recipient predicate rather than narrowing it, so
  // both legs of the exchange list; a `group:` room address resolves to
  // no identity label on either side, so room-addressed reports never
  // match.
  const withPeer = options.with === undefined ? undefined : agentRefAddressMatcher(options.with, registry);
  const withExchange = (() => {
    if (withPeer === undefined || toMatch === undefined) return undefined;
    const agentAddress: (value: string) => boolean = toMatch;
    const peerMatch: (value: string) => boolean = withPeer;
    return (to: string, from: string) =>
      (agentAddress(to) && peerMatch(from)) || (peerMatch(to) && agentAddress(from));
  })();
  const channelPrefix = options.channel === undefined ? undefined : `group:${options.channel}:`;
  const sender = (from: string | null): string | null =>
    from === null || registry === undefined ? null : resolveAgent(registry, from)?.handle ?? null;

  const candidates: DeadLetterCandidate[] = [];
  for (const row of scan.rows) {
    const envelope = row.envelope;
    if (envelope.to !== BUS_DEAD_LETTER_ADDRESS) continue;
    const report = busDeadLetterReport(envelope.body);
    candidates.push({
      cursor: row.cursor, receivedAt: row.receivedAt, priority: envelope.priority,
      id: envelope.id,
      // The retained original body is claim-key evidence even when the
      // report itself never parsed — it is read straight off the letter's
      // `payload.envelope.body`, the same defensive extraction the
      // retained-report parse uses.
      originalBody: busDeadLetterRetainedBody(envelope.body),
      // Expiry is the receipt's own deadline — receivedAt plus the wire TTL
      // the scan keeps unrewritten — the same `receivedAt + ttl` bound the
      // feed's liveness rule and `work mine`'s next/handoffs/deadLetters
      // sections apply. A receipt stamped ahead of the reader's clock
      // (cross-machine skew on a shared store) keeps that real deadline
      // rather than a clamp that would report it dead early.
      expiresAt: row.receivedAt + envelope.ttl,
      report,
      summary: busDeadLetterSummary(report),
      containsText: busDeadLetterContainsText(report).toLowerCase().replace(/\s+/g, ' '),
    });
  }

  const filtered = candidates.filter(candidate => {
    const report = candidate.report;
    if (contains !== undefined && !candidate.containsText.includes(contains)) return false;
    if (options.since !== undefined && candidate.receivedAt < options.since) return false;
    if (options.before !== undefined && candidate.receivedAt >= options.before) return false;
    if (options.priority !== undefined && candidate.priority !== options.priority) return false;
    if (options.id !== undefined && candidate.id !== options.id && report?.id !== options.id) return false;
    if (options.reason !== undefined && busDeadLetterReason(report) !== options.reason) return false;
    if (options.bodyKind !== undefined && report?.kind !== options.bodyKind) return false;
    if (channelPrefix !== undefined && (report?.to === null || report?.to === undefined ||
        !report.to.startsWith(channelPrefix))) return false;
    if (options.topic !== undefined && (report?.to === null || report?.to === undefined ||
        groupAddressTopicOf(report.to) !== options.topic)) return false;
    if (fromMatch !== undefined && (report?.from === null || report?.from === undefined || !fromMatch(report.from))) return false;
    if (excludeFromMatch !== undefined && (report?.from === null || report?.from === undefined || excludeFromMatch(report.from))) return false;
    // `with`+`to` is the exchange read, not a recipient narrowing: the
    // pairwise verdict on the ORIGINAL routing labels replaces the `--to`
    // predicate the way the reply-thread read swaps its addressed-to rule,
    // so both legs of the agent↔peer exchange list — and a report naming
    // no provable original endpoint pair never lists, the same "unknown
    // stays out" rule the sender filters keep.
    if (withExchange !== undefined) {
      if (report?.to === null || report?.to === undefined || report?.from === null ||
          report?.from === undefined || !withExchange(report.to, report.from)) return false;
    } else if (toMatch !== undefined &&
        (report?.to === null || report?.to === undefined || !toMatch(report.to))) return false;
    // The claim-key verdict reads the ORIGINAL envelope body the letter
    // retained, beside `bodyKind`'s transport-kind read: a dropped payload
    // or a keyless body can never match, so unknown stays out. `job`
    // reads the same retained body under the shared `busBodyJobMatch`
    // citation rule — a dropped payload or a body naming no job never
    // matches either — and `thread`, `inReplyTo`, `result` and `repo` read
    // it under the same own-field rules every bus read's filters apply: a
    // `note`/`context` body's thread label or reply citation, a
    // `work.result` body's outcome, a `work.post` body's own repo slug or
    // a repo-scoped claim key, every other body kind never matching.
    if (options.key !== undefined && !busBodyClaimKeyMatch(candidate.originalBody, options.key)) return false;
    if (options.job !== undefined && !busBodyJobMatch(candidate.originalBody, options.job)) return false;
    if (options.thread !== undefined && busBodyThread(candidate.originalBody) !== options.thread) return false;
    if (options.inReplyTo !== undefined && !busBodyInReplyToMatch(candidate.originalBody, options.inReplyTo)) return false;
    if (options.result !== undefined && busBodyResultOutcome(candidate.originalBody) !== options.result) return false;
    if (repoKey !== undefined && !busBodyRepoMatch(candidate.originalBody, repoKey)) return false;
    return true;
  });
  // The same claim order `work mine`'s deadLetters section lists: priority
  // band first, then store cursor — urgent letters surface ahead of routine.
  filtered.sort((a, b) => BUS_PRIORITIES.indexOf(a.priority) - BUS_PRIORITIES.indexOf(b.priority) || a.cursor - b.cursor);

  const limit = options.limit ?? BUS_DEAD_LETTERS_LIMIT_MAX;
  const letters = filtered.slice(0, limit).map(candidate => ({
    cursor: candidate.cursor, id: candidate.id, priority: candidate.priority,
    ts: new Date(candidate.receivedAt).toISOString(), expiresAt: new Date(candidate.expiresAt).toISOString(),
    originalId: candidate.report?.id ?? null, to: candidate.report?.to ?? null,
    from: candidate.report?.from ?? null, fromAgent: sender(candidate.report?.from ?? null),
    kind: candidate.report?.kind ?? null, reason: candidate.report?.reason ?? null,
    reasonKind: busDeadLetterReason(candidate.report),
    attempts: candidate.report?.attempts ?? null, payloadDropped: candidate.report?.payloadDropped ?? false,
    summary: candidate.summary,
  }));
  return { status: 'ok', source: 'available', letters, matched: filtered.length,
    omitted: filtered.length - letters.length,
    truncated: filtered.length > letters.length, skipped: scan.skipped, asOf };
}

/** Human-readable dead-letter lines shared by `phm agents bus dead-letters` and
 * `phm fleet bus-dead-letters`: the verified-missing store's own `dead-letter
 * store missing` line, one line per letter — ISO ts, priority band, wire id,
 * scrubbed summary, the original id (`unknown` when unprovable) and the
 * classified reason — then the `matched`/`shown`/`omitted`/`truncated`/
 * `source`/`as-of` summary and the skipped-damaged-rows note, so every
 * surface renders the same letter list identically. Callers print their own
 * flag-specific line for a non-ok result — `invalid: <reason>` or
 * `<status>: <reason>` — the same split the agents bus dispatcher keeps, so
 * this takes only the ok variant. */
export function formatBusDeadLetters(result: Extract<BusDeadLettersResult, { status: 'ok' }>): string[] {
  return [
    ...(result.source === 'missing' ? ['dead-letter store missing'] : []),
    ...result.letters.map(item =>
      `${item.ts} ${item.priority} ${item.id} ${item.summary}` +
      ` original=${item.originalId ?? 'unknown'} reason=${item.reasonKind}`),
    `matched=${result.matched} shown=${result.letters.length} omitted=${result.omitted}` +
      `${result.truncated ? ' truncated' : ''} source=${result.source} as-of=${result.asOf}`,
    ...(result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : []),
  ];
}
