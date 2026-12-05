/**
 * Comms claim-notices MCP adapter: the Slack claim-notice delivery
 * evidence — `readClaimNoticeView`, the same projection the isolated
 * fleet server's `fleet_claim_notices`, `phm fleet claim-notices`,
 * `ashlr fleet claim-notices` and the Verse fleet-claim-notices API
 * serve. Served twice off this one implementation:
 * `fleet_claim_notices` on the isolated phantom-fleet server (through
 * the `src/mcp/fleet-claim-notices.ts` shim) and
 * `ashlr_comms_claim_notices` on the native `phm mcp` gateway
 * (`handleCommsClaimNoticesTool`), so the two surfaces can never
 * disagree on the argument rule, the bound or a degraded read's
 * verdict.
 *
 * The view answers "which bus-v2 claim transitions (ASSIGNED /
 * RELEASED / BLOCKED / VERIFIED) produced a Slack notice, did the
 * send store record the Slack send, which notices are still pending
 * in the dry-run plan and which live claims have no bound thread" in
 * one call — where `ashlr_comms_slack_status` reports the whole
 * offline bridge report, `ashlr_comms_slack_replies` the reply-binding
 * counters, `ashlr_comms_slack_evidence` one thread's sent-receipt
 * bundle and `ashlr_agent_bus_claims`/`ashlr_agent_bus_board` the claim
 * and work-board state — none joins the claim ledger to the Slack
 * send-store delivery word per transition, so an MCP-connected agent
 * on the native gateway had to shell out to `phm fleet claim-notices`
 * or reach for the isolated fleet server.
 *
 * The result is the `ClaimNoticeView` verbatim: `v`/`generatedAt`,
 * `source` (ok/missing/unreadable), `bindings` count, `sent.total`
 * and `sent.recent` rows each carrying `state`, `claimId`, `at` and a
 * `delivery` word (`slack-sent` only when the send store holds a
 * `sent` receipt matching the notice's own envelope id, channel,
 * thread and a send time inside the receipt window; `no-slack-receipt`
 * when a healthy store matched none; `unknown` when the store or the
 * thread binding cannot prove either), the `delivery` summary
 * (`sendStore` state plus the three word counts over the recent
 * rows), `pending`/`pendingObservation` (the dry-run plan — planned
 * deliveries only, never sent) and `unbound` (live claims with no
 * bound thread). A `sent` ledger row means a durable bus note was
 * written, not that Slack delivered it; `slackConfigured` reports
 * config presence as true/false/'unknown', never a credential value.
 *
 * No arguments: the runs root, agent-network config, board, send
 * store and Slack receipt store all stay server-owned, so every key,
 * caller root, path, cwd or option is refused before any store read.
 * The read is bounded to five seconds exactly as the fleet server has
 * always run it: a throw or timeout reports `{ status: "unknown",
 * reason }` — `claim-notices-timeout`/`claim-notices-unavailable` —
 * with no counts and no raw exception text. Read-only: the projection
 * only joins existing reads (the dry run passes throwing send and
 * ledger writers), writes nothing, sends nothing, enqueues nothing,
 * claims nothing and alters no comms configuration; evidence only —
 * it grants no send, dispatch, claim or merge authority.
 */
import { readClaimNoticeView, type ClaimNoticeView, type ClaimNoticeViewOpts } from '../fleet/claim-notice-view.js';

/** The view takes no caller input — every store root stays server-owned. */
export function parseCommsClaimNoticesArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

/** Same bound the fleet server has always applied to this read. */
export const COMMS_CLAIM_NOTICES_TIMEOUT_MS = 5_000;

/**
 * Sentinel the bound rejects with, so a reader that happens to throw
 * an `Error('timeout')` still reports `claim-notices-unavailable` —
 * only the bound itself firing reports `claim-notices-timeout`.
 */
const CLAIM_NOTICES_TIMED_OUT = Symbol('claim-notices-timeout');

/** The default evidence read: the shared claim-notice view, verbatim. */
async function readClaimNoticesEvidence(opts: ClaimNoticeViewOpts): Promise<ClaimNoticeView> {
  return readClaimNoticeView(opts);
}

export interface CommsClaimNoticesDeps {
  /**
   * The bounded evidence read; defaults to `readClaimNoticeView`.
   * Tests inject a bound read or a spy — its result is served verbatim
   * inside the same five-second bound and degradation, so an injected
   * view can never smuggle an unbounded wait or raw detail onto either
   * surface. This is the shape `fleet-server.ts`'s
   * `readers.claimNotices` slot has always taken.
   */
  view?: () => Promise<unknown>;
  /**
   * Options forwarded to the default `readClaimNoticeView` when `view`
   * is not injected — `runsRoot`, `now`, `readBoard`, `readConfig`,
   * `readSendReceipts`. Lets a test steer the real projection against
   * crafted stores while every production caller keeps the
   * server-owned roots.
   */
  viewOpts?: ClaimNoticeViewOpts;
  /** Bound override for tests; the shipped read keeps the five-second bound. */
  timeoutMs?: number;
}

/**
 * Bounded read. A throw or timeout is reported as status `unknown`
 * with a short code — never an invented delivery word, pending plan
 * or unbound count, and never raw exception or path text.
 */
export async function readCommsClaimNotices(
  deps: CommsClaimNoticesDeps = {},
): Promise<unknown> {
  const read = deps.view ?? (() => readClaimNoticesEvidence(deps.viewOpts ?? {}));
  const timeoutMs = deps.timeoutMs ?? COMMS_CLAIM_NOTICES_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(CLAIM_NOTICES_TIMED_OUT), timeoutMs);
      }),
    ]);
  } catch (error) {
    return { status: 'unknown', reason: error === CLAIM_NOTICES_TIMED_OUT ? 'claim-notices-timeout' : 'claim-notices-unavailable' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Execute one `ashlr_comms_claim_notices` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * claim-notice view — a throwing or over-time read keeps its own
 * `unknown` status and reason rather than an invented delivery word.
 */
export async function handleCommsClaimNoticesTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsClaimNoticesArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsClaimNotices();
}
