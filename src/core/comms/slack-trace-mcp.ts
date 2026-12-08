/**
 * Comms Slack-trace MCP adapter: the per-request Slack trace —
 * `readSlackTraceView`, the same composition `phm fleet slack-trace
 * --json` prints, served twice off this one implementation:
 * `fleet_slack_trace` on the isolated phantom-fleet server (through
 * the `src/mcp/fleet-slack-trace.ts` shim) and
 * `ashlr_comms_slack_trace` on the native `phm mcp` gateway
 * (`handleCommsSlackTraceTool`), so the two surfaces can never
 * disagree on the argument rule, the row filters, the work-state
 * classification or the degraded evidence.
 *
 * `ashlr_comms_slack_evidence` answers the per-thread sent-receipt
 * bundle question, `ashlr_comms_slack_replies` the reply-binding
 * counters, `ashlr_comms_slack_status` the whole offline bridge
 * report and `ashlr_comms_work_state`/`ashlr_comms_work_trace` the
 * bus work-item state — none answers "for each ingested Slack
 * request, what did its journal receipt and same-thread reply
 * outcome record, optionally classified RECEIVED / ASSIGNED /
 * RUNNING / BLOCKED / VERIFIED against live claim bindings" in one
 * call, so an MCP-connected agent on the native gateway had to
 * shell out to `phm fleet slack-trace` or reach for the isolated
 * fleet server.
 *
 * `thread` keeps only rows on one Slack thread root ts (the CLI
 * `--thread` collection filter), `channelId` keeps only rows on one
 * Slack channel id (the CLI `--channel` post-filter), `messageTs`
 * keeps only rows for one Slack message ts (the CLI `--message`
 * post-filter — it requires both `thread` and `channelId`, the same
 * rule the CLI enforces) and `workState` adds the per-row
 * reporting-contract `state`/`stateAsOf`/`stateMissing` fields plus
 * the `claimSources` ownership-read verdicts (the CLI
 * `--work-state`). Every other key — caller root, path, cwd,
 * directory, runs/state root, clock, send, enqueue or claim option
 * — is refused before any store read; the runs and state roots
 * stay server-owned, the same roots the CLI reads.
 *
 * The result is the CLI `--json` document verbatim: `asOf`, `rows`
 * (channelId/threadTs/messageTs/at/ingress/outcome plus `replyTs`
 * when bound and the optional work-state fields — ids and
 * timestamps only, never message text, author ids, request ids or
 * paths), `counts` (total/answered/uncertain/busFailed/unanswered
 * recomputed over the kept rows), `sources` (journal and sends
 * state), the optional `journalProjectionOmitted`/`journalSkipped`/
 * `sendsSkipped` coverage markers, `scope`, `collectionScope`
 * echoing the applied filters and — only under `workState` —
 * `claimSources`. A collection failure returns the same fixed
 * degraded document the CLI prints — empty rows, degraded sources,
 * `sourceState: 'unavailable'` — never raw exception text, private
 * paths or an invented answered result. The read is bounded to
 * five seconds: a throw or timeout reports `{ status: "unknown",
 * reason: "slack-trace-timeout"|"slack-trace-unavailable" }` with
 * no rows and no raw exception text. Read-only: the view only joins
 * existing reads plus the dry claim/binding reads, writes nothing,
 * sends nothing, enqueues nothing, claims nothing, probes nothing
 * and alters no comms configuration; `answered` is reply transport
 * evidence, never delivery or execution proof, and the tool grants
 * no send, dispatch, claim or merge authority.
 */
import { isSlackChannelId, isSlackTs } from '../agents/slack-network.js';
import {
  readSlackTraceView,
  type SlackTraceViewDeps,
  type SlackTraceViewDocument,
} from './slack-trace-view.js';

export interface CommsSlackTraceArgs {
  /** Optional Slack thread root ts restricting collection (CLI `--thread`). */
  thread?: string;
  /** Optional Slack channel id keeping only that channel's rows (CLI `--channel`). */
  channelId?: string;
  /** Optional Slack message ts keeping one request's rows (CLI `--message`); requires `thread` and `channelId`. */
  messageTs?: string;
  /** Add the per-row work-item state classification and claimSources (CLI `--work-state`). */
  workState?: boolean;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call.
 * `thread`/`messageTs` take the Slack ts grammar, `channelId` the
 * Slack channel-id grammar, `messageTs` additionally requires both
 * `thread` and `channelId` (the CLI `--message` rule) and `workState`
 * is a boolean; unknown keys, caller roots, paths, working
 * directories, runs/state roots and clocks are all refused before
 * the store is touched.
 */
export function parseCommsSlackTraceArgs(args: Record<string, unknown>): CommsSlackTraceArgs | null {
  const thread = args['thread'];
  const channelId = args['channelId'];
  const messageTs = args['messageTs'];
  const workState = args['workState'];
  if (Object.keys(args).some(key => key !== 'thread' && key !== 'channelId' && key !== 'messageTs' && key !== 'workState') ||
    thread === null || channelId === null || messageTs === null || workState === null ||
    (thread !== undefined && (typeof thread !== 'string' || !isSlackTs(thread))) ||
    (channelId !== undefined && (typeof channelId !== 'string' || !isSlackChannelId(channelId))) ||
    (messageTs !== undefined &&
      (typeof messageTs !== 'string' || !isSlackTs(messageTs) || thread === undefined || channelId === undefined)) ||
    (workState !== undefined && typeof workState !== 'boolean')) return null;
  return {
    ...(thread !== undefined ? { thread: thread as string } : {}),
    ...(channelId !== undefined ? { channelId: channelId as string } : {}),
    ...(messageTs !== undefined ? { messageTs: messageTs as string } : {}),
    ...(workState !== undefined ? { workState: workState as boolean } : {}),
  };
}

export type CommsSlackTraceDeps = SlackTraceViewDeps & {
  /** Bound override for tests; the shipped read keeps the five-second bound. */
  timeoutMs?: number;
};

/** Same bound the other offline Slack status reads keep. */
export const COMMS_SLACK_TRACE_TIMEOUT_MS = 5_000;

/**
 * Bounded read of the shared trace view. The document is the CLI
 * `--json` shape verbatim — including the fixed degraded evidence a
 * throwing collector produces — so a partial or failed read never
 * claims whole-store coverage. A throw or timeout escaping the view
 * is reported as status `unknown` with a short code — never an
 * invented row, count or coverage flag, and never raw exception or
 * path text.
 */
export async function readCommsSlackTrace(
  input: CommsSlackTraceArgs,
  deps: CommsSlackTraceDeps = {},
): Promise<SlackTraceViewDocument | { status: 'unknown'; reason: string }> {
  const { timeoutMs, ...viewDeps } = deps;
  const bound = timeoutMs ?? COMMS_SLACK_TRACE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readSlackTraceView(input, viewDeps).then(result => result.doc),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), bound);
      }),
    ]);
  } catch (error) {
    return { status: 'unknown', reason: error instanceof Error && error.message === 'timeout' ? 'slack-trace-timeout' : 'slack-trace-unavailable' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Execute one `ashlr_comms_slack_trace` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload
 * (the native pipeline flags it `isError`); a well-formed call
 * returns the trace document — a throwing collector keeps its own
 * degraded evidence and an over-time read its own `unknown` status
 * rather than an invented answered result.
 */
export async function handleCommsSlackTraceTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsSlackTraceArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsSlackTrace(parsed);
}
