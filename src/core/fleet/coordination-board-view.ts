/** Read-only filters over the advisory coordination board. */
import { parseCoordinationClaimsFilters, type CoordinationClaimsFilters } from './coordination-claims-view.js';
import type { FleetAssignment, FleetBoard, FleetClaim, FleetMessage } from './coordination.js';

const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface CoordinationBoardFilters extends CoordinationClaimsFilters {
  from?: string;
  excludeFrom?: string;
  to?: string;
}

export type CoordinationBoardFilterInput = { [Key in keyof CoordinationBoardFilters]?: string };

export function parseCoordinationBoardFilters(input: CoordinationBoardFilterInput, now: number):
  { ok: true; filters: CoordinationBoardFilters } | { ok: false } {
  const { from, excludeFrom, to } = input;
  if ([from, excludeFrom, to].some(label => label !== undefined && !IDENT.test(label))) {
    return { ok: false };
  }
  const parsed = parseCoordinationClaimsFilters(input, now);
  if (!parsed.ok) return parsed;
  return { ok: true, filters: { ...parsed.filters, from, excludeFrom, to } };
}

const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ');
const windowed = (at: number, filters: CoordinationBoardFilters): boolean =>
  (filters.since === undefined || at >= filters.since) &&
  (filters.before === undefined || at < filters.before);

function claimMatch(claim: FleetClaim, filters: CoordinationBoardFilters): boolean {
  // Claims carry a claim owner but lack a sender and recipient.
  return filters.from === undefined && filters.to === undefined &&
    (filters.id === undefined || claim.id === filters.id) &&
    (filters.agent === undefined || claim.agent === filters.agent) &&
    (filters.repo === undefined || claim.repo.toLowerCase() === filters.repo) &&
    windowed(claim.claimedAt, filters) &&
    (filters.contains === undefined ||
      fold(`${claim.repo} ${claim.task} ${claim.agent} ${claim.id}`).includes(filters.contains));
}

function messageMatch(message: FleetMessage, filters: CoordinationBoardFilters): boolean {
  // Messages carry both addresses. Claim ownership and repo are absent.
  return filters.agent === undefined && filters.repo === undefined &&
    (filters.id === undefined || message.id === filters.id) &&
    (filters.from === undefined || message.from === filters.from) &&
    (filters.excludeFrom === undefined || message.from !== filters.excludeFrom) &&
    (filters.to === undefined || message.to === filters.to) &&
    windowed(message.at, filters) &&
    (filters.contains === undefined ||
      fold(`${message.from} ${message.to} ${message.body} ${message.id}`).includes(filters.contains));
}

function proposalMatch(proposal: FleetAssignment, filters: CoordinationBoardFilters): boolean {
  // Proposals carry a recipient and repo. Sender and claim ownership are absent.
  return filters.from === undefined && filters.agent === undefined &&
    (filters.id === undefined || proposal.id === filters.id) &&
    (filters.to === undefined || proposal.to === filters.to) &&
    (filters.repo === undefined || proposal.repo.toLowerCase() === filters.repo) &&
    windowed(proposal.at, filters) &&
    (filters.contains === undefined ||
      fold(`${proposal.repo} ${proposal.task} ${proposal.to} ${proposal.id}`).includes(filters.contains));
}

/**
 * The whole-board read narrowed by the supplied filters. An unfiltered or
 * empty filter set returns the board untouched; an unknown board stays
 * unknown with its empty lists and null `expiredClaims` — filters never
 * fabricate rows and never turn unknown into a verified-empty board.
 */
export function projectCoordinationBoard(board: FleetBoard, filters?: CoordinationBoardFilters): FleetBoard {
  if (board.state !== 'known' || filters === undefined ||
      Object.values(filters).every(value => value === undefined)) return board;
  return {
    ...board,
    claims: board.claims.filter(claim => claimMatch(claim, filters)),
    messages: board.messages.filter(message => messageMatch(message, filters)),
    proposals: board.proposals.filter(proposal => proposalMatch(proposal, filters)),
  };
}
