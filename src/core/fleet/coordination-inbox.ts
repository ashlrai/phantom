/**
 * Inbox projection over the advisory coordination board. The ledger's agent
 * labels are coordination names, not bus routing labels, so --from matches
 * the recorded sender exactly and never resolves through the agent registry.
 * Filtering is a read convenience only; it grants no authority.
 */
import { parseSince } from './agent-messages.js';
import type { FleetAssignment, FleetBoard, FleetMessage } from './coordination.js';

const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const CONTAINS_MAX = 512;
const INBOX_VIEW_CAP = 50;

export interface CoordinationInboxFilters {
  /** Exact sender label; proposals carry no sender and never match it. */
  from?: string;
  /** Sender label to drop, inverted — proposals carry no sender and stay listed. */
  excludeFrom?: string;
  /** Exact record id; messages and proposals each carry one. */
  id?: string;
  /** Keep only one record class. `message` drops proposals; `proposal` drops messages. */
  kind?: 'message' | 'proposal';
  /** One owner/name repo, compared case-insensitively; messages carry no repo and never match it. */
  repo?: string;
  /** Exact sender label to drop; proposals carry no sender and stay listed. */
  /** Exact sender label dropped — the inverted twin of `from`: proposals
   * carry no sender, so nothing proves one came from the excluded label and
   * they stay listed, the same rule every bus read's `--exclude-from`
   * applies. */
  /** Inclusive lower bound on the record's `at` stamp, epoch ms. */
  since?: number;
  /** Exclusive upper bound on the record's `at` stamp, epoch ms. */
  before?: number;
  /** Normalized case-insensitive needle matched against message bodies and proposal repo+task text. */
  contains?: string;
}

export interface CoordinationInboxFilterInput {
  from?: string;
  excludeFrom?: string;
  id?: string;
  kind?: string;
  repo?: string;
  /** `15m`, `2h`, `1d`, epoch ms or an ISO time — the shared parseSince grammar. */
  since?: string;
  before?: string;
  contains?: string;
}

export type CoordinationInboxQuery = { ok: true; filters: CoordinationInboxFilters } | { ok: false };

function containsNeedle(value: string | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value.trim() === '' || value.length > CONTAINS_MAX) return null;
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Shared validation for the CLI flags; `now` anchors the relative grammar once per read. */
export function parseCoordinationInboxFilters(input: CoordinationInboxFilterInput, now = Date.now()): CoordinationInboxQuery {
  const filters: CoordinationInboxFilters = {};
  for (const key of ['from', 'excludeFrom', 'id'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!IDENT.test(value)) return { ok: false };
    filters[key] = value;
  }
  if (input.kind !== undefined) {
    if (input.kind !== 'message' && input.kind !== 'proposal') return { ok: false };
    filters.kind = input.kind;
  }
  if (input.repo !== undefined) {
    // The same owner/name grammar the claims and board reads validate,
    // normalized to the lowercase key the stored repo compares under.
    if (!REPO.test(input.repo)) return { ok: false };
    filters.repo = input.repo.toLowerCase();
  }
  if (input.excludeFrom !== undefined) {
    if (!IDENT.test(input.excludeFrom)) return { ok: false };
    filters.excludeFrom = input.excludeFrom;
  }
  if (input.excludeFrom !== undefined) {
    if (!IDENT.test(input.excludeFrom)) return { ok: false };
    filters.excludeFrom = input.excludeFrom;
  }
  if (input.since !== undefined) {
    const since = parseSince(input.since, now);
    if (since === null) return { ok: false };
    filters.since = since;
  }
  if (input.before !== undefined) {
    const before = parseSince(input.before, now);
    if (before === null) return { ok: false };
    filters.before = before;
  }
  const needle = containsNeedle(input.contains);
  if (needle === null) return { ok: false };
  if (needle !== undefined) filters.contains = needle;
  return { ok: true, filters };
}

interface CoordinationInboxCoverage {
  matched: number | null;
  omitted: number | null;
}

export interface CoordinationInboxView {
  schema: 'fleet.coordination.v1';
  state: 'known' | 'unknown';
  messages: FleetMessage[];
  proposals: FleetAssignment[];
  coverage: { messages: CoordinationInboxCoverage; proposals: CoordinationInboxCoverage };
}

const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ');

function inboxPage<T>(rows: T[]): { shown: T[]; coverage: CoordinationInboxCoverage } {
  const shown = rows.slice(0, INBOX_VIEW_CAP);
  return { shown, coverage: { matched: rows.length, omitted: rows.length - shown.length } };
}

/**
 * The agent's inbox: live messages addressed to it or `all`, plus proposals
 * addressed to it, narrowed by the supplied filters. `--since`/`--before`
 * compose one [since, before) window on each record's `at` stamp — a record
 * stamped exactly at `before` never matches, the same exclusive upper bound
 * the bus reads apply. `--contains` keeps messages whose scrubbed body and
 * proposals whose repo and task carry the needle; `--from` keeps only posts
 * the named sender label wrote, so every proposal drops out of a sender
 * read; `--exclude-from` drops that sender's messages while proposals —
 * which record no sender — stay listed, the same exclusion rule the board
 * view applies; `--id` keeps only the row whose own id strictly equals it;
 * `--repo` keeps only proposals on that owner/name repo compared
 * case-insensitively — messages record no repo and drop out of a repo read,
 * the same "positive filters require the field on the row" rule the board
 * view's message and proposal matchers keep. Each class keeps the first 50
 * matches in ledger order and reports counts before and beyond the cap.
 * An unknown board has empty lists and null counts.
 * read, and `--exclude-from` drops posts the named sender label wrote under
 * the same exact match — proposals carry no sender, so an exclusion read
 * keeps them. Naming one label in both `--from` and `--exclude-from`
 * matches no message. An unknown board stays unknown with empty lists —
 * filters never fabricate rows.
 * read, while `--exclude-from` drops only posts the excluded label wrote —
 * proposals stay listed because no sender is recorded to exclude, the same
 * inverted twin every bus read's sender filter pair applies and the same
 * exact-label rule `work mine`'s coordination section follows. An unknown
 * board stays unknown with empty lists — filters never
 * fabricate rows.
 */
export function projectCoordinationInbox(board: FleetBoard, agent: string, filters: CoordinationInboxFilters = {}): CoordinationInboxView {
  if (board.state === 'unknown') {
    return {
      schema: board.schema,
      state: board.state,
      messages: [],
      proposals: [],
      coverage: {
        messages: { matched: null, omitted: null },
        proposals: { matched: null, omitted: null },
      },
    };
  }
  const windowed = (at: number): boolean =>
    (filters.since === undefined || at >= filters.since) &&
    (filters.before === undefined || at < filters.before);
  const needle = filters.contains;
  const messages = filters.kind === 'proposal' ? [] : board.messages.filter(message =>
    (message.to === agent || message.to === 'all') &&
    filters.repo === undefined &&
    (filters.id === undefined || message.id === filters.id) &&
    (filters.from === undefined || message.from === filters.from) &&
    (filters.excludeFrom === undefined || message.from !== filters.excludeFrom) &&
    windowed(message.at) &&
    (needle === undefined || fold(message.body).includes(needle)));
  const proposals = filters.from !== undefined || filters.kind === 'message' ? [] : board.proposals.filter(proposal =>
    proposal.to === agent &&
    (filters.id === undefined || proposal.id === filters.id) &&
    (filters.repo === undefined || proposal.repo.toLowerCase() === filters.repo) &&
    windowed(proposal.at) &&
    (needle === undefined || fold(`${proposal.repo} ${proposal.task}`).includes(needle)));
  const messagePage = inboxPage(messages);
  const proposalPage = inboxPage(proposals);
  return {
    schema: board.schema,
    state: board.state,
    messages: messagePage.shown,
    proposals: proposalPage.shown,
    coverage: { messages: messagePage.coverage, proposals: proposalPage.coverage },
  };
}
