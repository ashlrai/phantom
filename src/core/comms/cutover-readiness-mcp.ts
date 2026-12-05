/**
 * Comms cutover-readiness MCP adapter: the `fleet.comms-cutover-readiness.v1`
 * report — `buildCommsCutoverReadiness`, the same projection
 * `ashlr fleet comms-readiness`/`phm fleet comms-readiness` prints. Served
 * twice off this one implementation: `fleet_comms_readiness` on the
 * isolated phantom-fleet server (through the
 * `src/core/mcp/fleet-comms-readiness.ts` shim) and
 * `ashlr_comms_readiness` on the native `phm mcp` gateway
 * (`handleCommsReadinessTool`), so the two surfaces can never disagree on
 * the argument rule, a capability's state or the observed-count bound.
 *
 * `ashlr_comms_diagnose` rolls every comms leg up to fixed-code checks but
 * answers "is comms healthy", not "which parts of the email/iMessage
 * cutover are ready" — its legs stay leg-level verdicts while this report
 * folds the same readers into per-capability `ready`/`blocked`/
 * `unsupported`/`unverified` states with fixed next steps and the
 * `overall.blockers` rollup, the read an agent runs before treating
 * Commsbot as retirable. Saved config is never proof of delivery, so
 * `overall.commsbotRetirement` stays `not-evidenced` and `overall.state`
 * can never read `complete` while any capability is not `ready` — local
 * evidence alone never retires Commsbot.
 *
 * No arguments: every store root stays server-owned — the runs dir
 * resolves `ASHLR_RUNS_DIR` then `~/.ashlr-runs` under the process home
 * exactly as the CLI resolves it, the email-drop config, iMessage path
 * evidence and the saved Gmail triage/archive-plan stores all stay at
 * their fixed roots — and every key, caller root, path, cwd or
 * environment override is refused before the read runs. The shared
 * reader never throws and never sends, mutates config or touches
 * Messages itself: reader failures degrade to `unverified`, never to
 * `ready`, and deliberate draft-only send posture is never a blocker.
 * Only the four observed outbox counts (`queued`, `drafted`, `sent`,
 * `stuck`) may cross the MCP boundary — each must be a safe non-negative
 * integer or the `counts` field is dropped rather than passed through
 * unverified. The result is the report verbatim: fixed states, reason
 * codes, next-step commands and counts only — never paths, addresses,
 * handles, message bodies or exception text. Read-only: the projection
 * only joins existing reads, writes nothing, sends nothing, polls
 * nothing, archives nothing and alters no comms configuration; the tool
 * grants no send, pair, setup, cycle, dispatch, claim or delivery
 * authority; no caller root, path or cwd is accepted.
 */
import {
  buildCommsCutoverReadiness,
  type CommsCutoverReadinessDeps,
  type CommsCutoverReport,
} from './cutover-readiness.js';

/** The readiness read takes no caller input — every store root stays server-owned. */
export function parseCommsReadinessArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

/** Test seam: the same deps `phm fleet comms-readiness` and the fleet reader accept. */
export type CommsReadinessDeps = CommsCutoverReadinessDeps;

/**
 * One cutover-readiness read through the shared
 * `buildCommsCutoverReadiness` projection — the identical read
 * `ashlr fleet comms-readiness`/`phm fleet comms-readiness` runs, so a
 * capability's state, reason, next step and blocker rollup can never
 * diverge between the CLI and either MCP surface. The only adaptation is
 * the observed-count bound: `emailOutbox.counts` crosses the MCP boundary
 * as the four safe non-negative integers the outbox census reports —
 * `queued`, `drafted`, `sent`, `stuck` — and the field is dropped
 * entirely rather than passed through when any value fails that check,
 * so an injected or malformed count can never widen what leaves the
 * store. The shared reader never throws; its own per-reader degradation
 * keeps every unreadable leg `unverified` — unknown stays unknown,
 * never an invented `ready`.
 */
export async function readCommsReadiness(deps: CommsReadinessDeps = {}): Promise<CommsCutoverReport> {
  const report = await buildCommsCutoverReadiness(deps);
  const counts = report.capabilities.emailOutbox.counts;
  if (counts) {
    // Only the four observed numeric counts may cross the MCP boundary.
    const { queued, drafted, sent, stuck } = counts;
    if ([queued, drafted, sent, stuck].every(n => Number.isSafeInteger(n) && n >= 0)) {
      report.capabilities.emailOutbox.counts = { queued, drafted, sent, stuck };
    } else {
      delete report.capabilities.emailOutbox.counts;
    }
  }
  return report;
}

/**
 * Execute one `ashlr_comms_readiness` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * cutover report verbatim — its own per-capability honesty, never an
 * invented ready state.
 */
export async function handleCommsReadinessTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsReadinessArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsReadiness();
}
