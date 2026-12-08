/**
 * Shared Slack request-trace view: the `phm fleet slack-trace --json`
 * document composed once so the CLI and both MCP surfaces can never
 * disagree on the collection, the channel/message post-filters, the
 * recount, the `--work-state` classification or the degraded
 * evidence. `fleet_slack_trace` on the isolated phantom-fleet server
 * and `ashlr_comms_slack_trace` on the native `phm mcp` gateway serve
 * this same document through `src/core/comms/slack-trace-mcp.ts`.
 *
 * Read-only per-request trace: ingress receipt to same-thread reply
 * outcome. `answered` is reply transport evidence only; it never
 * proves RUNNING/VERIFIED task execution. Output is ids and
 * timestamps only, never text, author ids or paths. A collection
 * failure degrades to the fixed unavailable document — empty rows,
 * degraded sources, `sourceState: 'unavailable'` — never raw
 * exception text, private paths or an invented answered result.
 */
import { isSlackTs } from '../agents/slack-network.js';
import {
  readSlackRequestTrace,
  type SlackRequestTraceOptions,
  type SlackRequestTraceRead,
  type SlackTraceRow,
} from '../agents/slack-request-trace.js';
import type { SlackJournalRead } from '../agents/slack-journal.js';
import type { SlackSendReceiptRead } from '../agents/slack-send-receipts.js';
import { slackTraceRowsToWorkItems, type SlackTraceClaim } from './slack-trace-work-items.js';
import { classifyWorkItem, type WorkItemState } from './work-item-state.js';
import {
  claimNoticeDir, claimNoticePaths, readClaimThreadBindings, readClaimThreadBindingsState,
} from '../fleet/claim-notice-send.js';
import { readFleetBoard } from '../fleet/coordination.js';

/** The scope sentence every trace document carries verbatim. */
export const SLACK_TRACE_SCOPE =
  'Bounded local persisted journal and send evidence only; does not prove current runtime reachability.';

const sameMessageTs = (a: unknown, b: unknown): boolean => {
  if (!isSlackTs(a) || !isSlackTs(b)) return false;
  const normalize = (ts: string) => ts.replace(/^0+(?=\d)/, '').replace(/0+$/, '');
  return normalize(a) === normalize(b);
};

/** Live board claims joined to their claim-thread bindings (read-only: no reap, no writes). */
export function readSlackTraceClaims(deps: {
  readBoard?: typeof readFleetBoard;
  readBindings?: () => ReturnType<typeof readClaimThreadBindings>;
} = {}): SlackTraceClaim[] {
  const board = (deps.readBoard ?? readFleetBoard)({ reap: false });
  if (board.state !== 'known') return [];
  const bindings = deps.readBindings?.() ?? readClaimThreadBindings(claimNoticePaths(claimNoticeDir()).bindings);
  return board.claims.flatMap((claim) => {
    return bindings.filter((b) => b.claimId === claim.id && b.repo === claim.repo)
      .map((bound) => ({ claimId: claim.id, repo: claim.repo, agent: claim.agent, threadKey: bound.threadKey }));
  });
}

export type SlackTraceClaimSources = { board: 'ok' | 'unavailable'; bindings: 'ok' | 'unavailable' };

/** Read both ownership sources independently; failures never become empty evidence. */
export function readSlackTraceClaimsState(deps: {
  readBoard?: typeof readFleetBoard;
  readBindings?: () => ReturnType<typeof readClaimThreadBindingsState>;
} = {}): { claims: SlackTraceClaim[]; sources: SlackTraceClaimSources } {
  let board: ReturnType<typeof readFleetBoard> | undefined;
  let bindings: ReturnType<typeof readClaimThreadBindingsState> = null;
  try { board = (deps.readBoard ?? readFleetBoard)({ reap: false }); } catch { /* unavailable */ }
  try { bindings = (deps.readBindings ?? (() => readClaimThreadBindingsState(claimNoticePaths(claimNoticeDir()).bindings)))(); } catch { /* unavailable */ }
  const sources: SlackTraceClaimSources = { board: board?.state === 'known' ? 'ok' : 'unavailable', bindings: bindings === null ? 'unavailable' : 'ok' };
  const claims = board?.state === 'known' && bindings !== null
    ? board.claims.flatMap(claim => bindings!.filter(b => b.claimId === claim.id && b.repo === claim.repo)
      .map(bound => ({ claimId: claim.id, repo: claim.repo, agent: claim.agent, threadKey: bound.threadKey })))
    : [];
  return { claims, sources };
}

/** The trace row plus the `--work-state` classification fields when asked. */
export interface SlackTraceViewRow extends SlackTraceRow {
  state?: WorkItemState;
  stateAsOf?: string;
  stateMissing?: string[];
}

export interface SlackTraceViewDocument {
  asOf: string;
  rows: SlackTraceViewRow[];
  counts: { total: number; answered: number; uncertain: number; busFailed: number; unanswered: number };
  sources: { journal: SlackJournalRead['state']; sends: SlackSendReceiptRead['state'] };
  journalProjectionOmitted?: boolean;
  journalSkipped?: number;
  sendsSkipped?: number;
  sourceState?: 'unavailable';
  scope: string;
  collectionScope: { thread?: string; channelId?: string; messageTs?: string };
  claimSources?: SlackTraceClaimSources;
}

export interface SlackTraceViewInput {
  /** Restrict collection to one thread root ts (CLI `--thread`). */
  thread?: string;
  /** Keep only rows on this Slack channel id (CLI `--channel`). */
  channelId?: string;
  /** Keep only rows for this Slack message ts (CLI `--message`); callers enforce the thread+channel requirement. */
  messageTs?: string;
  /** Add the per-row reporting-contract state (CLI `--work-state`). */
  workState?: boolean;
}

export interface SlackTraceViewDeps {
  /** Journal runs root; default server-owned root (test seam). */
  runsDir?: string;
  /** Send-store state root; default server-owned root (test seam). */
  stateRoot?: string;
  /** Clock override forwarded to the trace read and the degraded asOf (test seam). */
  now?: () => Date;
  /** Trace collector; default readSlackRequestTrace (test seam; sync or async). */
  readTrace?: (options?: SlackRequestTraceOptions) => SlackRequestTraceRead | Promise<SlackRequestTraceRead>;
  /** Live-claims seam; when set it replaces readClaimsState and reports both sources ok. */
  readClaims?: () => readonly SlackTraceClaim[] | Promise<readonly SlackTraceClaim[]>;
  /** Ownership-source read; default readSlackTraceClaimsState (test seam; sync or async). */
  readClaimsState?: () => { claims: SlackTraceClaim[]; sources: SlackTraceClaimSources } | Promise<{ claims: SlackTraceClaim[]; sources: SlackTraceClaimSources }>;
}

export interface SlackTraceViewResult {
  /** false when the persisted trace collection itself failed — `doc` is then the fixed degraded evidence. */
  collected: boolean;
  doc: SlackTraceViewDocument;
}

/**
 * Compose the trace document the CLI prints under `--json`: collect the
 * bounded journal/send-store trace (thread-restricted when `thread` is
 * set), post-filter channel/message rows with the CLI's decimal-tolerant
 * message compare, recount outcomes over the kept rows, optionally
 * classify each row against live claim bindings, and echo the scope and
 * collection filters. A throwing collector returns the fixed degraded
 * document — never raw exception text — with `collected: false` so the
 * CLI keeps its exit-1 verdict and MCP keeps its honest unknown shape.
 */
export async function readSlackTraceView(
  input: SlackTraceViewInput = {},
  deps: SlackTraceViewDeps = {},
): Promise<SlackTraceViewResult> {
  const collectionScope: SlackTraceViewDocument['collectionScope'] = {
    ...(input.thread !== undefined ? { thread: input.thread } : {}),
    ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
    ...(input.messageTs !== undefined ? { messageTs: input.messageTs } : {}),
  };
  const readTrace = deps.readTrace ?? readSlackRequestTrace;
  let collected: SlackRequestTraceRead;
  try {
    collected = await readTrace({
      ...(deps.runsDir !== undefined ? { runsDir: deps.runsDir } : {}),
      ...(deps.stateRoot !== undefined ? { stateRoot: deps.stateRoot } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(input.thread !== undefined ? { thread: input.thread } : {}),
    });
  } catch {
    // Fixed shape only: never echo the thrown value (may carry paths or message text).
    let asOf: string;
    try { asOf = (deps.now ?? (() => new Date()))().toISOString(); }
    catch { asOf = new Date(0).toISOString(); }
    return {
      collected: false,
      doc: {
        asOf, rows: [],
        counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
        sources: { journal: 'degraded', sends: 'degraded' },
        sourceState: 'unavailable', scope: SLACK_TRACE_SCOPE, collectionScope,
        ...(input.workState ? { claimSources: { board: 'unavailable', bindings: 'unavailable' } } : {}),
      },
    };
  }
  const rows = collected.rows.filter((row) =>
    (input.channelId === undefined || row.channelId === input.channelId) &&
    (input.messageTs === undefined || sameMessageTs(row.messageTs, input.messageTs)));
  const counts = { total: rows.length, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 };
  for (const row of rows) {
    if (row.outcome === 'answered') counts.answered++;
    else if (row.outcome === 'uncertain') counts.uncertain++;
    else if (row.outcome === 'bus-failed') counts.busFailed++;
    else counts.unanswered++;
  }
  let outRows: SlackTraceViewRow[] = rows;
  let claimSources: SlackTraceClaimSources | undefined;
  if (input.workState) {
    let claims: readonly SlackTraceClaim[] = [];
    try {
      if (deps.readClaims) {
        claims = await deps.readClaims();
        claimSources = { board: 'ok', bindings: 'ok' };
      } else {
        const result = await (deps.readClaimsState ?? readSlackTraceClaimsState)();
        claims = result.claims;
        claimSources = result.sources;
      }
    } catch { claimSources = { board: 'unavailable', bindings: 'unavailable' }; }
    const unavailable = Object.entries(claimSources).filter(([, state]) => state !== 'ok').map(([source]) => `ownership source unavailable: ${source}`);
    const items = slackTraceRowsToWorkItems(rows, claims);
    outRows = rows.map((row, i) => {
      const c = classifyWorkItem(items[i]!, collected.asOf);
      return { ...row, state: c.state, stateAsOf: c.asOf, stateMissing: [...c.missing, ...unavailable] };
    });
  }
  return {
    collected: true,
    doc: {
      ...collected, rows: outRows, counts, scope: SLACK_TRACE_SCOPE, collectionScope,
      ...(claimSources ? { claimSources } : {}),
    },
  };
}
