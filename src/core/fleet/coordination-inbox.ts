/**
 * Inbox projection over the advisory coordination board. The ledger's agent
 * labels are coordination names, not bus routing labels, so --from matches
 * the recorded sender exactly and never resolves through the agent registry.
 * Filtering is a read convenience only; it grants no authority.
 */
import { parseSince } from './agent-messages.js';
import type { FleetAssignment, FleetBoard, FleetMessage } from './coordination.js';

const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTAINS_MAX = 512;

export interface CoordinationInboxFilters {
  /** Exact sender label; proposals carry no sender and never match it. */
  from?: string;
  /** Inclusive lower bound on the record's `at` stamp, epoch ms. */
  since?: number;
  /** Exclusive upper bound on the record's `at` stamp, epoch ms. */
  before?: number;
  /** Normalized case-insensitive needle matched against message bodies and proposal repo+task text. */
  contains?: string;
}

export interface CoordinationInboxFilterInput {
  from?: string;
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
  if (input.from !== undefined) {
    if (!IDENT.test(input.from)) return { ok: false };
    filters.from = input.from;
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

/** The per-class page the inbox read serves; coverage reports what the cap hid. */
const INBOX_VIEW_CAP = 50;

export interface CoordinationInboxCoverage {
  /** Filtered rows the class held before the page cap; null while the ledger state is unknown — never an invented 0. */
  matched: number | null;
  /** Matched rows the cap left out, so matched = shown + omitted on every read. */
  omitted: number | null;
}

export interface CoordinationInboxView {
  schema: 'fleet.coordination.v1';
  state: 'known' | 'unknown';
  messages: FleetMessage[];
  proposals: FleetAssignment[];
  /** Per-class honest totals: each class keeps the first INBOX_VIEW_CAP rows
   * in the ledger's own order — the oldest pending first, the order a polling
   * agent drains — and reports the filtered total it cut. */
  coverage: { messages: CoordinationInboxCoverage; proposals: CoordinationInboxCoverage };
}

const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ');

/**
 * The agent's inbox: live messages addressed to it or `all`, plus proposals
 * addressed to it, narrowed by the supplied filters. `--since`/`--before`
 * compose one [since, before) window on each record's `at` stamp — a record
 * stamped exactly at `before` never matches, the same exclusive upper bound
 * the bus reads apply. `--contains` keeps messages whose scrubbed body and
 * proposals whose repo and task carry the needle; `--from` keeps only posts
 * the named sender label wrote, so every proposal drops out of a sender
 * read. An unknown board stays unknown with empty lists — filters never
 * fabricate rows. Each class pages at most INBOX_VIEW_CAP rows in ledger
 * order and reports its filtered total under `coverage` — matched is the
 * count before the cap, omitted the rows it hid — the same honest-truncation
 * pair the claims and returns reads report, with nulls while the ledger
 * state is unknown.
 */
export function projectCoordinationInbox(board: FleetBoard, agent: string, filters: CoordinationInboxFilters = {}): CoordinationInboxView {
  const unknown: CoordinationInboxCoverage = { matched: null, omitted: null };
  if (board.state !== 'known') {
    return { schema: board.schema, state: board.state, messages: [], proposals: [],
      coverage: { messages: unknown, proposals: unknown } };
  }
  const windowed = (at: number): boolean =>
    (filters.since === undefined || at >= filters.since) &&
    (filters.before === undefined || at < filters.before);
  const needle = filters.contains;
  const messages = board.messages.filter(message =>
    (message.to === agent || message.to === 'all') &&
    (filters.from === undefined || message.from === filters.from) &&
    windowed(message.at) &&
    (needle === undefined || fold(message.body).includes(needle)));
  const proposals = filters.from !== undefined ? [] : board.proposals.filter(proposal =>
    proposal.to === agent &&
    windowed(proposal.at) &&
    (needle === undefined || fold(`${proposal.repo} ${proposal.task}`).includes(needle)));
  // Each class pages in the ledger's own order — oldest pending first, the
  // order a polling agent drains — capped at INBOX_VIEW_CAP with the same
  // matched/omitted coverage the claims and returns reads report, so a busy
  // inbox never passes a truncated slice off as the whole set.
  const page = <T>(rows: T[]): { shown: T[]; coverage: CoordinationInboxCoverage } => ({
    shown: rows.slice(0, INBOX_VIEW_CAP),
    coverage: { matched: rows.length, omitted: Math.max(0, rows.length - INBOX_VIEW_CAP) },
  });
  const messagePage = page(messages), proposalPage = page(proposals);
  return { schema: board.schema, state: board.state,
    messages: messagePage.shown, proposals: proposalPage.shown,
    coverage: { messages: messagePage.coverage, proposals: proposalPage.coverage } };
}
