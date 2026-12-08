import { isSlackChannelId, isSlackTs } from '../core/agents/slack-network.js';
import { readSlackRequestTrace, type SlackRequestTraceOptions } from '../core/agents/slack-request-trace.js';
import {
  readSlackTraceView, SLACK_TRACE_SCOPE,
  readSlackTraceClaims, readSlackTraceClaimsState,
} from '../core/comms/slack-trace-view.js';
import type { SlackTraceClaim } from '../core/comms/slack-trace-work-items.js';

export { readSlackTraceClaims, readSlackTraceClaimsState };

const usage = 'Usage: ashlr fleet slack-trace [--thread <ts>] [--channel <Slack channel id>] [--message <ts>] [--work-state] [--json]';

/**
 * Read-only per-request trace: ingress receipt to same-thread reply outcome.
 * Exit 0 requires both sources ok, a complete journal projection
 * (`journalProjectionOmitted` absent — an omitted tail leaves older requests
 * unproven), at least one request, and every row both
 * `answered` and carrying durable bus ingress evidence (`ingress !== 'unknown'`,
 * the same join fleet slack-evidence enforces). `answered` is reply transport
 * evidence only; it never proves RUNNING/VERIFIED task execution. Output is
 * ids and timestamps only, never text, author ids or paths.
 * `--work-state` adds the reporting-contract state per row (RECEIVED unless a
 * live claim bound to the request's thread names an owner); read-only, and
 * without the flag the output is unchanged.
 *
 * The document itself is composed once in `src/core/comms/slack-trace-view.ts`
 * so `fleet_slack_trace` and `ashlr_comms_slack_trace` serve the identical
 * `--json` shape; this handler keeps only argv parsing, exit codes and the
 * human rendering.
 */
export async function cmdFleetSlackTrace(
  args: string[],
  deps: SlackRequestTraceOptions & {
    readTrace?: typeof readSlackRequestTrace;
    readClaims?: () => readonly SlackTraceClaim[];
    readClaimsState?: typeof readSlackTraceClaimsState;
  } = {},
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`${usage}\nTrace each ingested Slack request from its journal receipt to its reply outcome.`);
    return 0;
  }
  let json = false;
  let workState = false;
  let thread: string | undefined;
  let channelId: string | undefined;
  let message: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--work-state') {
      workState = true;
    } else if (arg === '--thread') {
      const value = args[++i];
      if (thread !== undefined || !isSlackTs(value)) {
        console.error(usage);
        return 2;
      }
      thread = value;
    } else if (arg === '--channel') {
      const value = args[++i];
      if (channelId !== undefined || !isSlackChannelId(value)) {
        console.error(usage);
        return 2;
      }
      channelId = value;
    } else if (arg === '--message') {
      const value = args[++i];
      if (message !== undefined || !isSlackTs(value)) {
        console.error(usage);
        return 2;
      }
      message = value;
    } else {
      console.error(usage);
      return 2;
    }
  }
  if (message !== undefined && (thread === undefined || channelId === undefined)) {
    console.error(usage);
    return 2;
  }
  const selectedThread = thread ?? deps.thread;
  const { collected, doc: trace } = await readSlackTraceView({
    ...(selectedThread !== undefined ? { thread: selectedThread } : {}),
    ...(channelId !== undefined ? { channelId } : {}),
    ...(message !== undefined ? { messageTs: message } : {}),
    ...(workState ? { workState: true } : {}),
  }, deps);
  if (!collected) {
    if (json) {
      console.log(JSON.stringify(trace));
    } else {
      console.log(`slack trace evidence unavailable: persisted trace collection failed (journal=degraded sends=degraded) ` +
        `as of ${trace.asOf} (collection time, not a runtime probe); ${SLACK_TRACE_SCOPE} This is not a healthy no-match.` +
        (workState ? ' ownership sources: board=unavailable bindings=unavailable' : ''));
    }
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(trace));
  } else {
    console.log(`slack trace as of ${trace.asOf} (journal=${trace.sources.journal} sends=${trace.sources.sends}) ` +
      `scope: channel=${channelId ?? 'all'} thread=${selectedThread ?? 'all'}` +
      `${message !== undefined ? ` message=${message}` : ''}; ${SLACK_TRACE_SCOPE}`);
    if (trace.journalProjectionOmitted === true) {
      console.log('journal projection omitted valid stored rows; rows and counts cover the retained window only.');
    }
    const journalSkipped = trace.journalSkipped ?? 0;
    if (journalSkipped > 0) {
      console.log(`journal skipped ${journalSkipped} damaged stored row${journalSkipped === 1 ? '' : 's'}; rows and counts cover verified rows only.`);
    }
    if (trace.sendsSkipped !== undefined) {
      console.log(`send store skipped ${trace.sendsSkipped} damaged row(s); reply binding covers verified receipts only.`);
    }
    if (trace.claimSources) console.log(`ownership sources: board=${trace.claimSources.board} bindings=${trace.claimSources.bindings}`);
    if (trace.rows.length === 0) console.log('No matching request evidence; verification unsuccessful.');
    for (const row of trace.rows) {
      console.log(`${row.at} ${row.channelId} thread=${row.threadTs} msg=${row.messageTs} ingress=${row.ingress} -> ` +
        `${row.outcome.toUpperCase()}${row.evidence === 'unverified' ? ' (reply identity unverified)' : ''}${row.replyTs !== undefined ? ` reply=${row.replyTs}` : ''}` +
        `${row.state !== undefined ? ` state=${row.state} missing=${row.stateMissing?.length ? row.stateMissing.join(',') : 'none'}` : ''}`);
    }
  }
  const clean = trace.sources.journal === 'ok' && trace.sources.sends === 'ok' && trace.journalProjectionOmitted !== true &&
    (trace.journalSkipped ?? 0) === 0;
  // An answered row whose ingress is unknown has reply evidence but no bus receipt for the request itself; refuse it.
  return clean && (!workState || (trace.claimSources?.board === 'ok' && trace.claimSources.bindings === 'ok')) && trace.rows.length > 0 &&
    trace.rows.every((row) => row.outcome === 'answered' && row.ingress !== 'unknown') ? 0 : 1;
}
