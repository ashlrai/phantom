/**
 * Comms claim-notices MCP adapter: the read-only Slack claim-notice
 * view — `readClaimNoticeView`, the same projection `phm fleet
 * claim-notices`, `ashlr fleet claim-notices`, the desktop console view
 * and the Verse claim-notices API serve. Served twice off this one
 * implementation: `fleet_claim_notices` on the isolated phantom-fleet
 * server (through the `src/mcp/fleet-claim-notices.ts` shim) and
 * `ashlr_comms_claim_notices` on the native `phm mcp` gateway
 * (`handleCommsClaimNoticesTool`), so the two surfaces can never
 * disagree on the argument rule, the bound or a degraded read's
 * verdict.
 *
 * `ashlr_agent_bus_claims` lists the live claim ledger rows and
 * `ashlr_comms_slack_status` reports the whole offline bridge report
 * with its reply-binding counters — none answers "for each recent claim
 * state transition, was a Slack notice actually sent (receipt-verified
 * against the transport's own send store), which live claims have no
 * binding yet, and what would the next notice pass plan" in one call,
 * so an MCP-connected agent on the native gateway had to shell out to
 * `phm fleet claim-notices` or reach for the isolated fleet server.
 *
 * The view keeps its own contract verbatim: `v`/`generatedAt`/`source`
 * (`ok`, verified-`missing` or `unreadable` — never an invented empty
 * view), `bindings` the claim→thread binding count, `sent.total` and
 * `sent.recent` the newest ledger rows each carrying a `delivery`
 * verdict — `slack-sent` only on an exact-identity same-channel,
 * same-thread `sent` receipt inside the skew window, `no-slack-receipt`
 * on a healthy store with no match, `unknown` whenever the evidence is
 * incomplete — `delivery` the send-store state and per-verdict counts
 * over those rows, `pending` the dry-run plan (ASSIGNED/RELEASED/
 * BLOCKED/VERIFIED notices the next pass would post, text clipped) with
 * `pendingObservation` naming whether that plan was actually observed
 * (`known`, or `unknown` with a fixed reason — an unobserved plan is
 * never an empty plan), `unbound` the live claims no binding covers
 * (known-empty only on a known board) and `slackConfigured` the
 * agent-network `[slack]` section state. A `sent` row means a durable
 * bus note was written, NOT that Slack delivered it; `slack-sent` is
 * send-store receipt evidence, never delivery proof. Tokens, author
 * ids and file paths never enter the view.
 *
 * No arguments: the claim-notice dir, sent ledger, bindings, previous
 * snapshot, clocks, send store, agent-network config and fleet board
 * all stay server-owned, so every key, caller root, path, cwd or
 * option is refused before any store read. The read is bounded to five
 * seconds exactly as the fleet server has always run it: a throw or
 * timeout reports `{ status: "unknown", reason }` —
 * `claim-notices-timeout`/`claim-notices-unavailable` — with no view
 * fields and no raw exception text. Read-only: the projection only
 * joins existing reads plus one dry-run pass whose send, ledger-append
 * and snapshot-write stubs throw if ever invoked; it writes nothing,
 * sends nothing, enqueues nothing, claims nothing and alters no comms
 * configuration — the KILL switch is irrelevant because nothing
 * outward is attempted; evidence only — it grants no send, dispatch,
 * claim or merge authority.
 */
import { readClaimNoticeView } from '../fleet/claim-notice-view.js';

/** The view takes no caller input — every store root stays server-owned. */
export function parseCommsClaimNoticesArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

/** Same bound the fleet server has always applied to this read. */
export const COMMS_CLAIM_NOTICES_TIMEOUT_MS = 5_000;

/** The default evidence read: the read-only claim-notice view. */
async function readClaimNoticesEvidence(): Promise<unknown> {
  return readClaimNoticeView();
}

export interface CommsClaimNoticesDeps {
  /**
   * The bounded evidence read; defaults to `readClaimNoticeView`, the
   * projection `phm fleet claim-notices` runs. Tests inject a bound
   * read or a spy — its result is served verbatim inside the same
   * five-second bound and degradation, so an injected view can never
   * smuggle an unbounded wait or raw detail onto either surface.
   */
  read?: () => Promise<unknown>;
  /** Bound override for tests; the shipped read keeps the five-second bound. */
  timeoutMs?: number;
}

/**
 * Bounded read. A throw or timeout is reported as status `unknown` with
 * a short code — never an invented view, sent tally or pending plan,
 * and never raw exception or path text.
 */
export async function readCommsClaimNotices(
  deps: CommsClaimNoticesDeps = {},
): Promise<unknown> {
  const read = deps.read ?? readClaimNoticesEvidence;
  const timeoutMs = deps.timeoutMs ?? COMMS_CLAIM_NOTICES_TIMEOUT_MS;
  const timeout = Symbol('claim-notices-timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(timeout), timeoutMs);
      }),
    ]);
  } catch (error) {
    return { status: 'unknown', reason: error === timeout ? 'claim-notices-timeout' : 'claim-notices-unavailable' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Execute one `ashlr_comms_claim_notices` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * claim-notice view — a throwing or over-time read keeps its own
 * `unknown` status and reason rather than an invented healthy view.
 */
export async function handleCommsClaimNoticesTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsClaimNoticesArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsClaimNotices();
}
