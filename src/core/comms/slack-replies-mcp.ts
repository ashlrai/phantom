/**
 * Comms Slack-replies MCP adapter: the Slack reply-binding evidence —
 * which ingested Slack requests have a same-thread `sent` receipt
 * (answered) and which do not (unanswered), the `replies` section of
 * `buildSlackBridgeStatus` flattened to its own document with the
 * journal/send-store coverage flags hoisted beside it. Served twice off
 * this one implementation: `fleet_slack_replies` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-slack-replies.ts`
 * shim) and `ashlr_comms_slack_replies` on the native `phm mcp` gateway
 * (`handleCommsSlackRepliesTool`), so the two surfaces can never
 * disagree on the argument rule, the projection, the bound or a
 * degraded read's verdict.
 *
 * `ashlr_comms_channel_health` reports only the Slack bridge's one
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdict with its request-coverage
 * proof, `ashlr_comms_slack_evidence` one thread's durable sent-receipt
 * bundle and `ashlr_comms_slack_status` the whole offline bridge report
 * with the same counters nested under `replies` — none serves the
 * standalone reply-binding evidence document "which requests still lack
 * a same-thread sent receipt, oldest first, with the capped samples and
 * the journal/send-store coverage the counts rest on" that
 * `fleet_slack_replies` has always returned, so an MCP-connected agent
 * on the native gateway had to reach for the isolated fleet server.
 *
 * The document keeps the fleet contract verbatim: `asOf` (the bridge
 * status `at` stamp) plus `state`, `answered`, `unanswered`,
 * `oldestUnansweredAt`, `uncertainSends`, `unverified`,
 * `uncertainRequests`, `rejected`, `futureDated`, the capped
 * `unansweredSample` and `busFailed`/`busFailedSample` rows, and —
 * only when the bounded reads actually skipped rows —
 * `journalProjectionOmitted`, `journalSkipped` and `sendsSkipped`, so a
 * partial read never claims whole-store coverage. The counters are not
 * disjoint totals: `unverified`, `uncertainRequests` and `busFailed`
 * overlap by construction, an `attempted` send is never an answer and
 * a `sent` receipt is recorded send evidence, never delivery proof.
 * Unknown stays unknown — a missing or degraded journal keeps
 * `state` missing/degraded and the counts cover verified rows only,
 * never an invented zero.
 *
 * No arguments: the agent-network config, comms config, Slack journal,
 * send receipts and work board all stay server-owned, so every key,
 * caller root, path, cwd or option is refused before any store read.
 * The read is bounded to five seconds exactly as the fleet server has
 * always run it: a throw or timeout reports `{ status: "unknown",
 * reason }` — `slack-replies-timeout`/`slack-replies-unavailable` —
 * with no counts and no raw exception text. Read-only: the projection
 * only joins existing reads, writes nothing, sends nothing, enqueues
 * nothing, claims nothing, probes nothing and alters no comms
 * configuration; evidence only — it grants no send, dispatch, claim or
 * merge authority.
 */
import { buildSlackBridgeStatus, type SlackBridgeStatus } from '../agents/slack-status.js';

/** The replies read takes no caller input — every store root stays server-owned. */
export function parseCommsSlackRepliesArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

/** Same bound the fleet server has always applied to this read. */
export const COMMS_SLACK_REPLIES_TIMEOUT_MS = 5_000;

/**
 * The reply-binding evidence document: the bridge status `replies`
 * section verbatim (including its optional `sendsSkipped`) plus `asOf`
 * and the hoisted journal coverage flags — `journalProjectionOmitted`
 * only ever `true` (present when the bounded journal projection dropped
 * valid stored rows) and `journalSkipped` only when the bounded parse
 * verified a nonzero damaged-row count.
 */
export type CommsSlackRepliesEvidence = SlackBridgeStatus['replies'] & {
  asOf: string;
  journalProjectionOmitted?: true;
  journalSkipped?: number;
};

/**
 * The `replies` section of one bridge-status report as the standalone
 * evidence document both MCP surfaces serve — field-for-field the
 * projection the fleet server has always run, coverage flags hoisted
 * from `journal` beside `asOf`.
 */
export function projectCommsSlackReplies(status: SlackBridgeStatus): CommsSlackRepliesEvidence {
  const { state, answered, unanswered, oldestUnansweredAt, uncertainSends, unverified, uncertainRequests, rejected, futureDated, unansweredSample, busFailed, busFailedSample, sendsSkipped } = status.replies;
  return { asOf: status.at, state, answered, unanswered, oldestUnansweredAt, uncertainSends, unverified, uncertainRequests, rejected, futureDated, unansweredSample, busFailed, busFailedSample,
    ...(status.journal.projectionOmitted === true ? { journalProjectionOmitted: true as const } : {}),
    ...(status.journal.skipped !== undefined ? { journalSkipped: status.journal.skipped } : {}),
    ...(sendsSkipped !== undefined ? { sendsSkipped } : {}) };
}

/** The default evidence read: the replies slice of the offline bridge status. */
async function readSlackRepliesEvidence(): Promise<CommsSlackRepliesEvidence> {
  return projectCommsSlackReplies(buildSlackBridgeStatus());
}

export interface CommsSlackRepliesDeps {
  /**
   * The bounded evidence read; defaults to the `replies` slice of the
   * offline `buildSlackBridgeStatus` projection. Tests inject a bound
   * read or a spy — its result is served verbatim inside the same
   * five-second bound and degradation, so an injected document can
   * never smuggle an unbounded wait or raw detail onto either surface.
   */
  replies?: () => Promise<unknown>;
  /** Bound override for tests; the shipped read keeps the five-second bound. */
  timeoutMs?: number;
}

/**
 * Bounded read. A throw or timeout is reported as status `unknown` with
 * a short code — never an invented answered/unanswered count, sample or
 * coverage flag, and never raw exception or path text.
 */
export async function readCommsSlackReplies(
  deps: CommsSlackRepliesDeps = {},
): Promise<unknown> {
  const read = deps.replies ?? readSlackRepliesEvidence;
  const timeoutMs = deps.timeoutMs ?? COMMS_SLACK_REPLIES_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
  } catch (error) {
    return { status: 'unknown', reason: error instanceof Error && error.message === 'timeout' ? 'slack-replies-timeout' : 'slack-replies-unavailable' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Execute one `ashlr_comms_slack_replies` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * reply-binding evidence document — a throwing or over-time read keeps
 * its own `unknown` status and reason rather than an invented healthy
 * count.
 */
export async function handleCommsSlackRepliesTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsSlackRepliesArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsSlackReplies();
}
